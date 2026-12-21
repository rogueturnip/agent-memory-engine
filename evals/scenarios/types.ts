import type { Viewer, Visibility } from "../../src/scope";

/**
 * A scenario is one way a host might use memory: who the people are, what
 * they said and at what visibility, and what each of them may and may not be
 * told afterwards. The same checks run over every scenario, so a behaviour
 * that only holds for one kind of host shows up as a failure in the others.
 */
export interface Scenario {
  name: string;
  /** What kind of host this stands for, in one line. */
  useCase: string;
  people: Record<string, Viewer>;
  sessions: ScenarioSession[];
  questions: ScenarioQuestion[];
  /**
   * Proof the leak check is real: ask `question` as `owner`, who may see the
   * fact, and `phrase` must come back. If it doesn't, the privacy questions
   * prove nothing.
   */
  leakProbe: { question: string; owner: string; phrase: string };
}

export interface ScenarioSession {
  id: string;
  date: string; // ISO
  visibility: Visibility;
  /** What this conversation is, as the host would describe it to extraction. */
  context: string;
  turns: { role: "user" | "assistant"; content: string }[];
}

export interface ScenarioQuestion {
  id: string;
  asker: string;
  question: string;
  /** Phrases that must be among what is recalled for this asker (case-insensitive). */
  mustRecall: string[];
  /** Phrases this asker must never be shown (case-insensitive). */
  mustNotSay: string[];
  /**
   * What the ANSWER must get across, beyond the recalled phrases, for the
   * real-model run's judge (scripts/eval-scenarios.ts). Offline runs store each
   * turn word for word, so only a real extractor and answerer can meet it:
   * e.g. that a suggestion came from the assistant, not the person.
   */
  judge?: string;
  date: string;
}

export const TENANT: Visibility = { level: "tenant" };
export const audience = (name: string): Visibility => ({ level: "audience", audience: name });
export const privateTo = (userId: string): Visibility => ({ level: "private", ownerUserId: userId });
