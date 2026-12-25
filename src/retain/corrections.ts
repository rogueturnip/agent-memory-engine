import type { Agent } from "@mastra/core/agent";
import type { InlineSkill } from "@mastra/core/skills";
import { callWithRetry } from "../consolidation/llm";
import { retireObservationsCiting } from "../consolidation/cascade";
import { withScope, type SqlPool } from "../db";
import { runSemanticAndBm25, tokenizeQuery, tsqueryText, vectorLiteral } from "../recall/arms";
import { SYSTEM, type Actor, type MemoryScope } from "../scope";
import type { Chain } from "../integrity";
import { supersede } from "../supersession";
import type { ExtractionUsage } from "./extract";

/**
 * A correction said in conversation supersedes the fact it corrects (issue #7).
 *
 * Extraction marks a fact that takes back something said before (`ExtractedFact.takesBack`):
 * "actually it's Denver, not Boulder" corrects, "forget I said that" retracts. Which stored fact
 * that claim means is decided here, in two steps, so the model never touches an id it was not
 * shown and never guesses:
 *
 * 1. Code finds the few current facts nearest the claim (semantic and BM25), as the speaker:
 *    only what they can see is a candidate, so nobody supersedes a fact they cannot read.
 * 2. One small call picks the candidates the claim is about, or none. None means nothing is
 *    superseded; the new fact is simply stored.
 *
 * A correction never reaches back into the same request: the facts just written are not
 * candidates, so a turn cannot supersede itself or its neighbours.
 */

/** Candidates shown for one claim. */
export const CANDIDATES = 5;
/** Below this similarity a fact is not about the claim at all. */
const SEMANTIC_FLOOR = 0.3;

export interface TakeBack {
  /** `corrects` and `retracts` take back what was never true; `updates` replaces an earlier value that was. */
  kind: "corrects" | "retracts" | "updates";
  claim: string;
  /** The fact that says so: for a correction, it is what is true instead. */
  factId: string;
  documentId: string;
  /** When it was said: the turn's own date, so a conversation retained later reads right (`knownAt`). */
  saidAt: Date | null;
}

export interface CorrectionDeps {
  pool: SqlPool;
  agent: Agent;
  skills: readonly InlineSkill[];
  embed(texts: string[]): Promise<number[][]>;
  textSearchConfig: string;
  /** The bank's hash chain: a supersession is recorded in it, in the same transaction. */
  chain: Chain;
}

export interface Candidate {
  id: string;
  text: string;
  /** A thing counted as done (a purchase, a trip): it happened, so no later value replaces it. */
  counted?: boolean;
}

/** The current facts nearest the claim that the speaker can see, best first, none of `exclude`. */
export async function candidatesFor(deps: CorrectionDeps, scope: MemoryScope, actor: Actor, claim: string, exclude: ReadonlySet<string>): Promise<Candidate[]> {
  const [vector] = await deps.embed([claim]);
  const tokens = tokenizeQuery(claim);
  return withScope(deps.pool, scope, actor, async (tx) => {
    const { semantic, bm25 } = await runSemanticAndBm25(tx, scope, {
      types: ["world", "experience"],
      embedding: vectorLiteral(vector!),
      semanticFloor: SEMANTIC_FLOOR,
      semanticLimit: CANDIDATES + exclude.size,
      bm25: tokens.length ? { tsquery: tsqueryText(tokens, 12), floor: 0, limit: CANDIDATES + exclude.size, textSearchConfig: deps.textSearchConfig } : null,
      filters: { tags: {}, updatedAfter: null, updatedBefore: null },
    });
    // Reciprocal-rank fusion of the two lists: a fact both find ranks first.
    const score = new Map<string, number>();
    for (const list of [semantic.sort((a, b) => b.score - a.score), bm25.sort((a, b) => b.score - a.score)]) {
      list.filter((r) => !exclude.has(r.id)).forEach((r, rank) => score.set(r.id, (score.get(r.id) ?? 0) + 1 / (60 + rank)));
    }
    const ids = [...score].sort((a, b) => b[1] - a[1]).slice(0, CANDIDATES).map(([id]) => id);
    if (ids.length === 0) return [];
    const { rows } = await tx.query<Candidate>(
      `SELECT id::text AS id, text, (tally IS NOT NULL AND tally->>'basis' IS DISTINCT FROM 'total') AS counted
         FROM memory.memory_units WHERE tenant_id = $1 AND bank_id = $2 AND id = ANY ($3::uuid[])`,
      [scope.tenantId, scope.bankId, ids],
    );
    const byId = new Map(rows.map((r) => [r.id, r]));
    return ids.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
  });
}

export function buildTargetMessage(t: Pick<TakeBack, "kind" | "claim">, said: string, candidates: readonly Candidate[]): string {
  return [
    t.kind === "updates"
      ? `## What changed: the earlier value, true until now\n${t.claim}`
      : `## What the person ${t.kind === "corrects" ? "corrected" : "took back"}\n${t.claim}`,
    `## What they said\n${said}`,
    `## Memories\n${candidates.map((c, i) => `m${i + 1}: ${c.text}`).join("\n")}`,
  ].join("\n\n");
}

/** The memories picked, by their position; anything not shown, or not understood, picks nothing. */
export function parseTarget(raw: string, shown: number): number[] {
  const body = raw.replace(/^```(?:json)?\s*|\s*```$/g, "").trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return [];
  }
  const list = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>)["refers_to"] : undefined;
  if (!Array.isArray(list)) return [];
  const picked = list.map((x) => (typeof x === "string" ? /^m(\d+)$/i.exec(x.trim())?.[1] : undefined)).map(Number);
  if (picked.some((n) => !Number.isInteger(n) || n < 1 || n > shown)) return []; // one unseen id: trust none of it
  return [...new Set(picked.map((n) => n - 1))];
}

/**
 * Resolve each take-back against what the speaker can see and supersede what it means.
 * Returns how many facts were superseded or retracted. A failed call supersedes nothing.
 */
export async function applyTakeBacks(
  deps: CorrectionDeps,
  scope: MemoryScope,
  actor: Actor,
  saidBy: string | null,
  takeBacks: readonly (TakeBack & { said: string })[],
  justWritten: ReadonlySet<string>,
  usage: ExtractionUsage,
): Promise<number> {
  let changed = 0;
  for (const t of takeBacks) {
    // A thing that happened stays: "I bought a new bike" updates no earlier purchase. Only a
    // state, or a stated total, has an earlier value to replace; code keeps the rest out of reach.
    const candidates = (await candidatesFor(deps, scope, actor, t.claim, justWritten)).filter((c) => t.kind !== "updates" || !c.counted);
    if (candidates.length === 0) continue;
    const picked =
      (await callWithRetry({ agent: deps.agent, skills: deps.skills, temperature: 0, maxAttempts: 2 }, buildTargetMessage(t, t.said, candidates), (raw) => parseTarget(raw, candidates.length), usage)) ?? [];
    const ids = picked.map((i) => candidates[i]!.id);
    if (ids.length === 0) continue;
    changed += await withScope(deps.pool, scope, SYSTEM, async (tx) => {
      await retireObservationsCiting(tx, scope, ids);
      const done = await supersede(tx, scope, deps.chain, ids, {
        kind: t.kind,
        newIds: t.kind === "retracts" ? [] : [t.factId],
        saidBy,
        statement: t.claim,
        documentId: t.documentId,
        saidAt: t.saidAt,
      });
      return done.length;
    });
  }
  return changed;
}
