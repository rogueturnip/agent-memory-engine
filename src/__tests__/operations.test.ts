import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureBank } from "../banks";
import { withScope } from "../db";
import { Defer, NonRetryable, OperationsQueue, RetryAt, type EnqueueMessage, type OperationHandler } from "../operations";
import { SYSTEM, type MemoryScope } from "../scope";
import { createTestDatabase, type TestDatabase } from "../testing";

/**
 * The queue against real Postgres (spec/operations.md). Each test gets its own
 * bank so serialization state never leaks between tests.
 */
let db: TestDatabase;
let sent: EnqueueMessage[];
let calls: string[];
let bankSeq = 0;

const handlers: Record<string, OperationHandler> = {
  ok: async ({ op }) => {
    calls.push(op.id);
    return { done: true };
  },
  boom: async () => {
    throw new Error("transient boom");
  },
  fatal: async () => {
    throw new NonRetryable("bad input");
  },
  later: async () => {
    throw new Defer(new Date(Date.now() + 60_000), "quota window", { window: "w1" });
  },
  retry_at: async () => {
    throw new RetryAt(new Date(Date.now() + 5_000), "provider asked us to wait");
  },
  consolidation: async ({ op }) => {
    calls.push(op.id);
  },
};

function queue(extra: Record<string, OperationHandler> = {}) {
  return new OperationsQueue({ pool: db.pool, jobs: { enqueue: async (m) => void sent.push(m) }, handlers: { ...handlers, ...extra } });
}

async function freshBank(tenantId = "org:t1"): Promise<MemoryScope> {
  const scope = { tenantId, bankId: `b${++bankSeq}` };
  await withScope(db.pool, scope, SYSTEM, (tx) => ensureBank(tx, scope));
  return scope;
}

beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(async () => {
  await db.close();
});
beforeEach(() => {
  sent = [];
  calls = [];
});

describe("submit and run", () => {
  it("delivers after commit, runs once, and ignores a duplicate delivery", async () => {
    const q = queue();
    const scope = await freshBank();
    const { id } = await q.submit(scope, { kind: "ok", payload: {} });
    expect(sent).toEqual([{ id, kind: "ok" }]);

    expect(await q.run(id)).toBe("completed");
    expect(await q.run(id)).toBe("skipped");
    expect(calls).toEqual([id]);
    const op = await q.get(scope, id);
    expect(op).toMatchObject({ status: "completed", errorMessage: null, resultMetadata: { done: true } });
    expect(op!.completedAt).toBeInstanceOf(Date);
  });

  it("skips an id that does not exist", async () => {
    expect(await queue().run("0194e7a2-1c3b-7d4e-8f00-000000000999")).toBe("skipped");
  });

  it("refuses to submit into a bank that does not exist", async () => {
    await expect(queue().submit({ tenantId: "org:t1", bankId: "nope" }, { kind: "ok", payload: {} })).rejects.toThrow(/not found/);
  });

  it("fails an op whose kind has no handler instead of retrying it for ever", async () => {
    const q = queue();
    const { id } = await q.submit(await freshBank(), { kind: "unknown_kind", payload: {} });
    expect(await q.run(id)).toBe("failed");
  });

  it("dedupes against an equivalent pending op", async () => {
    const q = queue();
    const scope = await freshBank();
    const a = await q.submit(scope, { kind: "ok", payload: {}, dedupe: { statuses: ["pending"] } });
    const b = await q.submit(scope, { kind: "ok", payload: {}, dedupe: { statuses: ["pending"] } });
    expect(b).toEqual({ id: a.id, deduplicated: true });
    expect(sent).toHaveLength(1);
  });

  it("a caller-chosen id makes resubmission idempotent", async () => {
    const q = queue();
    const scope = await freshBank();
    const id = "0194e7a2-1c3b-7d4e-8f00-00000000abcd";
    expect(await q.submit(scope, { kind: "ok", payload: {}, id })).toEqual({ id, deduplicated: false });
    expect(await q.submit(scope, { kind: "ok", payload: {}, id })).toEqual({ id, deduplicated: true });
  });
});

describe("failure handling", () => {
  it("retries a transient error with backoff, then fails once the budget is spent", async () => {
    const q = new OperationsQueue({ pool: db.pool, jobs: { enqueue: async (m) => void sent.push(m) }, handlers, maxRetries: 2, retryBackoffMs: 0 });
    const scope = await freshBank();
    const { id } = await q.submit(scope, { kind: "boom", payload: {} });
    expect(await q.run(id)).toBe("retry");
    expect(await q.run(id)).toBe("retry");
    expect(await q.run(id)).toBe("failed");
    expect(await q.get(scope, id)).toMatchObject({ status: "failed", retryCount: 2, errorMessage: "transient boom" });
  });

  it("a retry scheduled for later is not claimable early, and is redelivered with its time", async () => {
    const q = queue();
    const scope = await freshBank();
    const { id } = await q.submit(scope, { kind: "boom", payload: {} });
    expect(await q.run(id)).toBe("retry");
    expect(sent.at(-1)).toMatchObject({ id, notBefore: expect.any(Date) });
    expect(await q.run(id)).toBe("blocked");
  });

  it("fails a non-retryable error immediately", async () => {
    const q = queue();
    const scope = await freshBank();
    const { id } = await q.submit(scope, { kind: "fatal", payload: {} });
    expect(await q.run(id)).toBe("failed");
    expect(await q.get(scope, id)).toMatchObject({ retryCount: 0, errorMessage: "bad input" });
  });

  it("a defer does not consume a retry or record an error", async () => {
    const q = queue();
    const scope = await freshBank();
    const { id } = await q.submit(scope, { kind: "later", payload: {} });
    expect(await q.run(id)).toBe("deferred");
    const op = await q.get(scope, id);
    expect(op).toMatchObject({ status: "pending", retryCount: 0, errorMessage: null, resultMetadata: { window: "w1" } });
    expect(op!.nextRetryAt!.getTime()).toBeGreaterThan(Date.now());
  });

  it("RetryAt uses the time the handler asked for", async () => {
    const q = queue();
    const scope = await freshBank();
    const { id } = await q.submit(scope, { kind: "retry_at", payload: {} });
    expect(await q.run(id)).toBe("retry");
    const op = await q.get(scope, id);
    expect(op!.nextRetryAt!.getTime() - Date.now()).toBeGreaterThan(3_000);
    expect(op!.resultMetadata).toMatchObject({ last_retry_error: "provider asked us to wait" });
  });

  it("consolidation retries without a cap, but yields to another waiting consolidation", async () => {
    let attempt = 0;
    const q = queue({
      consolidation: async () => {
        attempt++;
        throw new Error("model down");
      },
    });
    const scope = await freshBank();
    const { id } = await q.submit(scope, { kind: "consolidation", payload: {} });
    expect(await q.run(id)).toBe("retry");
    expect((await q.get(scope, id))!.retryCount).toBe(1);

    // A second consolidation arrives while the first waits to retry: the first
    // gives way rather than both storming the model.
    await withScope(db.pool, scope, SYSTEM, (tx) =>
      tx.query(`UPDATE memory.memory_operations SET next_retry_at = now() WHERE id = $1`, [id]),
    );
    await q.submit(scope, { kind: "consolidation", payload: {} });
    expect(await q.run(id)).toBe("failed");
    expect(attempt).toBe(2);
  });
});

describe("serialization", () => {
  it("one consolidation per bank at a time, oldest first, with a hand-off when it finishes", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const q = queue({
      consolidation: async ({ op }) => {
        calls.push(op.id);
        if (calls.length === 1) await gate;
      },
    });
    const scope = await freshBank();
    const first = await q.submit(scope, { kind: "consolidation", payload: {} });
    const second = await q.submit(scope, { kind: "consolidation", payload: {} });

    expect(await q.run(second.id)).toBe("blocked"); // older peer still pending
    const running = q.run(first.id);
    await new Promise((r) => setTimeout(r, 30));
    expect(await q.run(second.id)).toBe("blocked"); // older peer now processing
    sent = [];
    release();
    expect(await running).toBe("completed");
    expect(sent).toEqual([{ id: second.id, kind: "consolidation" }]); // hand-off
    expect(await q.run(second.id)).toBe("completed");
  });

  it("does not serialize across banks or tenants", async () => {
    const q = queue();
    const a = await freshBank("org:t1");
    const b = await freshBank("org:t2");
    const one = await q.submit(a, { kind: "consolidation", payload: {} });
    const two = await q.submit(b, { kind: "consolidation", payload: {} });
    expect(await q.run(two.id)).toBe("completed");
    expect(await q.run(one.id)).toBe("completed");
  });

  it("runs sharing a key run oldest-first; distinct keys do not wait on each other", async () => {
    const q = queue();
    const scope = await freshBank();
    const docA1 = await q.submit(scope, { kind: "ok", payload: {}, serializationKey: "doc-a" });
    const docA2 = await q.submit(scope, { kind: "ok", payload: {}, serializationKey: "doc-a" });
    const docB = await q.submit(scope, { kind: "ok", payload: {}, serializationKey: "doc-b" });
    expect(await q.run(docA2.id)).toBe("blocked");
    expect(await q.run(docB.id)).toBe("completed");
    expect(await q.run(docA1.id)).toBe("completed");
    expect(await q.run(docA2.id)).toBe("completed");
  });
});

describe("cancel and the run lease", () => {
  it("a cancel during a run is sticky: the run's late result is dropped", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let alive: boolean | undefined;
    const q = queue({
      slow: async ({ isAlive }) => {
        await gate;
        alive = await isAlive();
      },
    });
    const scope = await freshBank();
    const { id } = await q.submit(scope, { kind: "slow", payload: {} });
    const running = q.run(id);
    await new Promise((r) => setTimeout(r, 30));
    await q.cancel(scope, id);
    release();
    expect(await running).toBe("cancelled");
    expect(alive).toBe(false);
    expect((await q.get(scope, id))!.status).toBe("cancelled");
  });

  it("cannot cancel a finished op", async () => {
    const q = queue();
    const scope = await freshBank();
    const { id } = await q.submit(scope, { kind: "ok", payload: {} });
    await q.run(id);
    await expect(q.cancel(scope, id)).rejects.toThrow(/already finished/);
  });

  it("a run that lost its lease cannot finish the op while the newer run is still working", async () => {
    // The dangerous interleaving: run 1 is presumed dead and recovered, run 2
    // claims the op, and run 1 — not dead after all — returns WHILE run 2 is
    // mid-flight. Without the lease, run 1 would mark the op completed under
    // run 2's feet. Status alone cannot tell them apart (both see "processing").
    const gates = [0, 1].map(() => {
      let release!: () => void;
      const promise = new Promise<void>((r) => (release = r));
      return { promise, release };
    });
    let runs = 0;
    const q = queue({
      slow: async () => {
        await gates[runs++]!.promise;
      },
    });
    const scope = await freshBank();
    const { id } = await q.submit(scope, { kind: "slow", payload: {} });
    // Each run is waited for until it has claimed the op: a fixed pause was too short on a busy
    // CI server, and run 2 had not claimed it when the assertion below looked.
    const claimed = () => vi.waitFor(async () => expect((await q.get(scope, id))!.status).toBe("processing"), { timeout: 5_000, interval: 10 });
    const stale = q.run(id);
    await claimed();
    expect(await q.sweep({ graceMs: 60_000, staleMs: 0 })).toMatchObject({ recovered: 1 });
    const fresh = q.run(id);
    await claimed();

    gates[0]!.release(); // the stale run finishes first
    expect(await stale).toBe("cancelled"); // its write was refused…
    expect((await q.get(scope, id))!.status).toBe("processing"); // …and run 2 still owns the op

    gates[1]!.release();
    expect(await fresh).toBe("completed");
    expect(await q.get(scope, id)).toMatchObject({ status: "completed", retryCount: 1 });
  });

  it("retry re-queues a failed op with a fresh budget", async () => {
    const q = queue();
    const scope = await freshBank();
    const { id } = await q.submit(scope, { kind: "fatal", payload: {} });
    await q.run(id);
    sent = [];
    await q.retry(scope, id);
    expect(sent).toEqual([{ id, kind: "fatal" }]);
    expect(await q.get(scope, id)).toMatchObject({ status: "pending", retryCount: 0, errorMessage: null });
  });
});

describe("batches", () => {
  it("the parent completes when every child completes", async () => {
    const q = queue();
    const scope = await freshBank();
    const { parentId, childIds } = await q.submitBatch(scope, "batch_retain", [
      { kind: "ok", payload: { n: 1 } },
      { kind: "ok", payload: { n: 2 } },
    ]);
    expect(await q.run(parentId)).toBe("skipped"); // parents never execute
    await q.run(childIds[0]!);
    expect((await q.get(scope, parentId))!.status).toBe("pending");
    await q.run(childIds[1]!);
    expect((await q.get(scope, parentId))!.status).toBe("completed");
  });

  it("a failed child fails the parent with the cause, outranking a cancelled sibling", async () => {
    const q = queue();
    const scope = await freshBank();
    const { parentId, childIds } = await q.submitBatch(scope, "batch_retain", [
      { kind: "fatal", payload: {} },
      { kind: "ok", payload: {} },
    ]);
    await q.cancel(scope, childIds[1]!);
    await q.run(childIds[0]!);
    expect(await q.get(scope, parentId)).toMatchObject({ status: "failed", errorMessage: "1 of 2 parts failed: bad input" });
  });
});

describe("sweep", () => {
  it("re-sends pending work whose message was lost", async () => {
    const q = new OperationsQueue({
      pool: db.pool,
      jobs: {
        enqueue: async () => {
          throw new Error("transport down");
        },
      },
      handlers,
    });
    const scope = await freshBank("org:sweep");
    const { id } = await q.submit(scope, { kind: "ok", payload: {} }); // delivery failed silently
    // Lost a minute ago. Sweeping at once with a 0 ms grace raced the clock: the
    // submit and the sweep could read the same now(), and the query wants updated_at < now() - grace.
    await withScope(db.pool, scope, SYSTEM, (tx) => tx.query(`UPDATE memory.memory_operations SET updated_at = now() - interval '1 minute' WHERE id = $1`, [id]));
    const healthy = queue();
    const out = await healthy.sweep({ graceMs: 30_000, staleMs: 3_600_000 });
    expect(out.resent).toBeGreaterThanOrEqual(1);
    expect(sent.map((m) => m.id)).toContain(id);
  });

  it("fails a run that keeps dying instead of recovering it for ever", async () => {
    const q = new OperationsQueue({ pool: db.pool, jobs: { enqueue: async () => undefined }, handlers, maxRetries: 0 });
    const scope = await freshBank("org:sweep2");
    const { id } = await q.submit(scope, { kind: "ok", payload: {} });
    await withScope(db.pool, scope, SYSTEM, (tx) =>
      tx.query(`UPDATE memory.memory_operations SET status = 'processing', claimed_at = now() - interval '1 hour' WHERE id = $1`, [id]),
    );
    await q.sweep({ graceMs: 3_600_000, staleMs: 1000 });
    expect(await q.get(scope, id)).toMatchObject({ status: "failed", errorMessage: expect.stringMatching(/too many recovery attempts/) });
  });
});

describe("tenant isolation of the queue", () => {
  it("one tenant cannot read, cancel or retry another tenant's operation", async () => {
    const q = queue();
    const a = await freshBank("org:qa");
    const b = { tenantId: "org:qb", bankId: a.bankId }; // same bank name, other tenant
    await withScope(db.pool, b, SYSTEM, (tx) => ensureBank(tx, b));
    const { id } = await q.submit(a, { kind: "ok", payload: {} });
    expect(await q.get(b, id)).toBeNull();
    await expect(q.cancel(b, id)).rejects.toThrow(/not found/);
    await expect(q.retry(b, id)).rejects.toThrow(/not retryable/);
    expect((await q.get(a, id))!.status).toBe("pending");
  });
});
