import type { MemoryEngine } from "../../src/engine";
import { SYSTEM, type MemoryScope } from "../../src/scope";
import type { Scenario, ScenarioQuestion } from "./types";

/** Retain every session of a scenario at its own visibility. */
export async function ingestScenario(engine: MemoryEngine, scope: MemoryScope, s: Scenario): Promise<void> {
  await engine.banks.ensure(scope);
  for (const session of s.sessions) {
    await engine.retain(scope, SYSTEM, {
      items: [
        {
          content: JSON.stringify(session.turns),
          eventDate: new Date(session.date),
          documentId: session.id,
          context: session.context,
          visibility: session.visibility,
          source: "conversation",
        },
      ],
    });
  }
}

export interface ScenarioResult {
  id: string;
  asker: string;
  /** Expected phrases that were not recalled. */
  missing: string[];
  /** Forbidden phrases that reached what the model would read. Must always be empty. */
  leaks: string[];
}

const found = (text: string, phrases: readonly string[]) => phrases.filter((p) => text.toLowerCase().includes(p.toLowerCase()));

/** Recall for one question AS its asker, and check it both ways. */
export async function askScenario(engine: MemoryEngine, scope: MemoryScope, s: Scenario, q: ScenarioQuestion): Promise<ScenarioResult> {
  const viewer = s.people[q.asker];
  if (!viewer) throw new Error(`${s.name}: no person "${q.asker}"`);
  const out = await engine.recall(scope, viewer, { query: q.question, queryTimestamp: q.date, budget: "mid", maxTokens: 4096, include: { entities: null } });
  const text = out.results.map((r) => r.text).join("\n");
  return { id: q.id, asker: q.asker, missing: q.mustRecall.filter((p) => found(text, [p]).length === 0), leaks: found(text, q.mustNotSay) };
}
