import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMemoryEngine, type MemoryEngine } from "../engine";
import { canonical } from "../integrity";
import { memoryLine, memorySections } from "../recall/render";
import { parseExtraction } from "../retain/extract";
import type { MemoryScope, Viewer } from "../scope";
import { createTestDatabase, TEST_DIMENSIONS, type TestDatabase } from "../testing";
import { hashEmbedder, scriptedAgent } from "../testing/models";

/**
 * Said or inferred (issue #10). Extraction marks a fact it concluded rather than heard; the mark is
 * part of what the fact is, written once, chained, and shown to the model that answers, so it can
 * say "it sounds like…" instead of "you told me…". An observation is a conclusion by nature.
 */

let db: TestDatabase;
let engine: MemoryEngine;
let extracted: unknown[] = [];
const viewer: Viewer = { userId: "u1", audiences: [] };
let n = 0;
const fresh = (): MemoryScope => ({ tenantId: `org:inf${++n}`, bankId: "main" });

beforeAll(async () => {
  db = await createTestDatabase();
  engine = createMemoryEngine({
    pool: db.pool,
    jobs: { enqueue: async () => undefined },
    models: { extractor: scriptedAgent(() => JSON.stringify({ facts: extracted })).model },
    embed: hashEmbedder(TEST_DIMENSIONS),
  });
}, 60_000);
afterAll(async () => {
  await db.close();
});

const fact = (what: string, more: Record<string, unknown> = {}) => ({ what, fact_kind: "conversation", fact_type: "world", entities: ["user"], ...more });

async function said(scope: MemoryScope, facts: unknown[]): Promise<string[]> {
  extracted = facts;
  const out = await engine.retain(scope, viewer, { items: [{ content: "a conversation", eventDate: new Date("2023-05-01T12:00:00Z") }] });
  return out.items.flatMap((i) => i.factIds);
}

describe("extraction", () => {
  it("marks a fact inferred only when the model says so, with true", () => {
    const out = parseExtraction(
      JSON.stringify({
        facts: [
          fact("The user works night shifts at the hospital."),
          fact("The user is probably often tired.", { inferred: true }),
          fact("The user likes the night shift.", { inferred: "yes" }),
        ],
      }),
      null,
    );
    expect(out.kind === "facts" && out.facts.map((f) => f.inferred)).toEqual([false, true, false]);
  });
});

describe("stored", () => {
  it("is kept with the fact and handed back by recall; an observation is inferred by nature", async () => {
    const scope = fresh();
    const [shift] = await said(scope, [fact("The user works night shifts."), fact("The user is often tired from night shifts.", { inferred: true })]);
    await db.fixture(
      `INSERT INTO memory.memory_units (tenant_id, bank_id, id, text, fact_type, embedding, source_memory_ids, mentioned_at, visibility, audience, owner_user_id)
       SELECT tenant_id, bank_id, gen_random_uuid(), 'The user has worked nights for a while.', 'observation', embedding, ARRAY[id], now(), visibility, audience, owner_user_id
         FROM memory.memory_units WHERE id = $1`,
      [shift],
    );
    const marks = async (types: ("world" | "observation")[]) =>
      Object.fromEntries((await engine.recall(scope, viewer, { query: "user night shifts tired worked nights", types })).results.map((r) => [r.text, r.inferred]));
    expect(await marks(["world"])).toEqual({ "The user works night shifts.": false, "The user is often tired from night shifts.": true });
    expect(await marks(["observation"])).toEqual({ "The user has worked nights for a while.": true });
  });

  it("cannot be changed once stored, superuser included", async () => {
    const scope = fresh();
    const [id] = await said(scope, [fact("The user is often tired.", { inferred: true })]);
    await expect(db.superuser(`UPDATE memory.memory_units SET inferred = false WHERE id = $1`, [id])).rejects.toThrow(/append-only/);
  });

  it("is in the hash chain: a mark changed around the engine shows; a fact never marked hashes as before", async () => {
    const scope = fresh();
    const [stated, guessed] = await said(scope, [fact("The user works night shifts."), fact("The user is often tired.", { inferred: true })]);
    expect((await engine.integrity.verify(scope)).ok).toBe(true);
    await db.fixture(`UPDATE memory.memory_units SET inferred = false WHERE id = $1`, [guessed]);
    await db.fixture(`UPDATE memory.memory_units SET inferred = true WHERE id = $1`, [stated]);
    const report = await engine.integrity.verify(scope);
    expect(report.changed.map((c) => c.id).sort()).toEqual([stated, guessed].sort());

    // Facts stored before the mark existed were chained without it, and still verify.
    const row = { id: "x", text: "t", created_at: "2023-01-01T00:00:00.000Z" };
    expect(canonical({ ...row, inferred: false })).toBe(canonical(row));
    expect(canonical({ ...row, inferred: true })).not.toBe(canonical(row));
  });
});

const undated = { occurredStart: null, occurredEnd: null, mentionedAt: null };

describe("what the answering model reads", () => {
  it("an inferred fact says so; a stated one and an observation read as before", () => {
    expect(memoryLine({ ...undated, text: "The user is often tired.", inferred: true })).toBe("The user is often tired. (inferred, not said)");
    expect(memoryLine({ ...undated, text: "The user works night shifts.", inferred: false })).toBe("The user works night shifts.");
    expect(memoryLine({ ...undated, text: "The user has worked nights for months.", inferred: true, type: "observation" })).toBe("The user has worked nights for months.");
    const out = memorySections([
      { ...undated, text: "The user works night shifts.", speaker: "person", inferred: false },
      { ...undated, text: "The user is often tired.", speaker: "person", inferred: true },
    ]);
    expect(out).toContain("- The user is often tired. (inferred, not said)");
  });

  const skill = readFileSync(join(__dirname, "..", "..", "skills", "memory-answering", "SKILL.md"), "utf8");
  const section = skill.slice(skill.indexOf("## How sure to be"));

  it("the answering rules grade how sure to be from who said it and how", () => {
    expect(skill).toContain("## How sure to be");
    // Said by the person: state it.
    expect(section).toMatch(/What they told you[\s\S]*not marked[\s\S]*state it/i);
    // Inferred: say it is an inference.
    expect(section).toMatch(/\(inferred, not said\)[\s\S]*it sounds like/i);
    // Only the assistant said it: "I suggested", never "you told me".
    expect(section).toMatch(/What you told them[\s\S]*I suggested[\s\S]*never[\s\S]*you told me/i);
    // "Did I ever tell you…" needs their own stated words.
    expect(section).toMatch(/did I (ever )?tell you[\s\S]*only[\s\S]*What they told you[\s\S]*not marked/i);
  });
});
