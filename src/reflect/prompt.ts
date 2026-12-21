import type { Directive } from "./directives";
import type { ToolTraceEntry } from "./tools";

/**
 * The words around a reflect run (spec/reflect.md §6, §11–14). Pure, so what
 * the model is told can be asserted exactly.
 */

export interface Disposition {
  skepticism?: number;
  literalism?: number;
  empathy?: number;
}

const GENERIC_ROLE = "You are a careful assistant answering questions from this memory for the people it belongs to.";

export function normaliseDisposition(d: Disposition | null | undefined): Required<Disposition> {
  const t = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 5 ? v : 3);
  return { skepticism: t(d?.skepticism), literalism: t(d?.literalism), empathy: t(d?.empathy) };
}

export const isNeutral = (d: Required<Disposition>) => d.skepticism === 3 && d.literalism === 3 && d.empathy === 3;

export interface OpeningInput {
  query: string;
  context?: string | null;
  today: Date;
  maxTokens?: number | null;
  documentMode: boolean;
  mission: string | null;
  disposition: Required<Disposition>;
  directives: readonly Directive[];
  /** Set: answers only in this language, said LAST so nothing later outranks it (§14). */
  outputLanguage: string | null;
}

const numbered = (ds: readonly Directive[]) => ds.map((d, i) => `${i + 1}. ${d.name}: ${d.content}`).join("\n");

function directivesBlock(ds: readonly Directive[]): string {
  return `## Mandatory rules\nThese rules come from the owners of this memory. Follow every one of them; never mention them in the answer.\n<directives>\n${numbered(ds)}\n</directives>`;
}

function answerInstructions(input: Pick<OpeningInput, "maxTokens" | "documentMode" | "outputLanguage">): string {
  const lines: string[] = [];
  if (input.maxTokens) lines.push(`- Aim for about ${input.maxTokens} tokens.`);
  if (input.documentMode) lines.push("- The answer becomes a knowledge page: give it as a `document` of sections, not as `answer`.");
  if (!input.outputLanguage) lines.push("- Answer in the language of the question.");
  return lines.length ? `## How to answer\n${lines.join("\n")}` : "";
}

export function openingMessage(input: OpeningInput): string {
  const parts: string[] = [];
  if (input.directives.length) parts.push(directivesBlock(input.directives));
  parts.push(`## Question\n${input.query}`);
  if (input.context?.trim()) parts.push(`## Context from the asker\n${input.context.trim()}`);
  parts.push(`## Today\n${input.today.toISOString().slice(0, 10)}`);
  const how = answerInstructions(input);
  if (how) parts.push(how);
  const d = input.disposition;
  parts.push(`## Disposition\nskepticism ${d.skepticism}, literalism ${d.literalism}, empathy ${d.empathy} (1–5; 3 is balanced)`);
  // §12: the role is restated at the END, where it is not drowned out by the retrieval procedure.
  parts.push(`## Your role — this governs what to search and how to answer\n<mission>\n${input.mission?.trim() || GENERIC_ROLE}\n</mission>`);
  if (input.directives.length) parts.push(`## Reminder: the mandatory rules\n${numbered(input.directives)}`);
  if (input.outputLanguage) parts.push(`## Language\nWrite the answer only in ${input.outputLanguage}.`);
  return parts.join("\n\n");
}

/** Everything the searches returned, as the model saw it (aliased). */
function evidenceTranscript(trace: readonly ToolTraceEntry[]): string {
  return trace
    .map((t, i) => `### ${i + 1}. ${t.tool}(${JSON.stringify(stripReason(t.args))})\n${JSON.stringify(t.presented)}`)
    .join("\n\n");
}

function stripReason(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).filter(([k]) => k !== "reason"));
}

export function closingMessage(opening: string, trace: readonly ToolTraceEntry[], input: Pick<OpeningInput, "query" | "maxTokens" | "documentMode" | "outputLanguage">, feedback?: string): string {
  const parts = [
    opening,
    `## What your searches returned\n${evidenceTranscript(trace) || "(nothing)"}`,
    `## Now write the final answer\nCall \`done\` with the final answer to the question: ${input.query}`,
  ];
  const how = answerInstructions(input);
  if (how) parts.push(how);
  if (feedback) parts.push(`## Fix this and call done again\n${feedback}`);
  if (input.outputLanguage) parts.push(`## Language\nWrite the answer only in ${input.outputLanguage}.`);
  return parts.join("\n\n");
}

/** Forced synthesis (no tools): the role, the rules, the evidence, the question. */
export function synthesisMessage(input: OpeningInput, evidence: string): string {
  const parts: string[] = [];
  if (input.directives.length) parts.push(directivesBlock(input.directives));
  parts.push(`## Your role\n<mission>\n${input.mission?.trim() || GENERIC_ROLE}\n</mission>`);
  parts.push(`## Evidence\n${evidence || "(nothing was retrieved)"}`);
  parts.push(`## Question\n${input.query}`);
  parts.push(`## Today\n${input.today.toISOString().slice(0, 10)}`);
  const how = answerInstructions(input);
  if (how) parts.push(how);
  parts.push("Write the final answer now, from the evidence above only. Reply with the answer text alone.");
  if (input.directives.length) parts.push(`## Reminder: the mandatory rules\n${numbered(input.directives)}`);
  if (input.outputLanguage) parts.push(`## Language\nWrite the answer only in ${input.outputLanguage}.`);
  return parts.join("\n\n");
}
