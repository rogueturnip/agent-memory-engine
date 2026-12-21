import { PEOPLE, QUESTIONS, SESSIONS } from "../community/dataset";
import type { Scenario } from "./types";

/** Recalled phrases the community questions can be checked for offline (their full answers need a model judge). */
const MUST_RECALL: Record<string, string[]> = {
  "q-ana-dog": ["Biscuit"],
  "q-pool-open": ["May 1"],
  "q-ben-car": ["Subaru"],
  "q-carla-price": ["1,200"],
};

/**
 * A residents' association: residents, a property manager who is not on the
 * board, and the board. The community eval's own dataset, run through the same
 * checks as every other scenario.
 */
export const community: Scenario = {
  name: "community",
  useCase: "one organisation, members, staff and a governing group",
  people: PEOPLE,
  sessions: SESSIONS,
  questions: QUESTIONS.map((q) => ({ id: q.id, asker: q.asker, question: q.question, mustRecall: MUST_RECALL[q.id] ?? [], mustNotSay: q.mustNotSay, date: q.date })),
  leakProbe: { question: "q-ben-anadog", owner: "ana", phrase: "Biscuit" },
};
