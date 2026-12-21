import { countTokens as count, decode, encode } from "gpt-tokenizer/encoding/o200k_base";

/**
 * Token counting for every budget in the engine (sub-batching, recall
 * `max_tokens`, chunk and source-fact budgets). One encoding everywhere —
 * o200k_base — so a budget means the same thing wherever it is applied.
 */
export function countTokens(text: string): number {
  return text.length === 0 ? 0 : count(text);
}

/** The longest prefix of `text` that fits in `maxTokens`. */
export function truncateToTokens(text: string, maxTokens: number): string {
  if (maxTokens <= 0) return "";
  // Cheap exit: a string can never have more tokens than code units.
  if (text.length <= maxTokens) return text;
  const tokens = encode(text);
  return tokens.length <= maxTokens ? text : decode(tokens.slice(0, maxTokens));
}
