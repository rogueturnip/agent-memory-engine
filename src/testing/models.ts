import type { MastraModelConfig } from "@mastra/core/llm";
import { Agent } from "@mastra/core/agent";
import { MockLanguageModelV3 } from "ai/test";

/**
 * Deterministic stand-ins for the models, for tests here and in hosts.
 *
 * `scriptedAgent` replies with whatever `reply` returns for each call and
 * records every prompt it was sent, so a test can assert both what the engine
 * did with an answer and what it asked (which skills were activated, which
 * date it passed). `hashEmbedder` maps text to a stable unit vector where
 * texts sharing words point the same way — enough for nearest-neighbour
 * behaviour to be meaningful without a real model.
 */

export interface ScriptedCall {
  system: string[];
  user: string[];
  /** Tools offered on this call, by name. */
  tools: string[];
  /** The tool choice the caller forced: "auto", "required", "none", or a tool's name. */
  toolChoice: string;
  /** Results of earlier tool calls in this run, as the model received them. */
  toolResults: { toolName: string; output: unknown }[];
  /** The temperature this call asked for, if any. */
  temperature?: number;
}

/** A scripted reply: text, or tool calls (a tool-using model's turn). */
export type ScriptedReply =
  | string
  | { text: string; finishReason?: "stop" | "length" }
  /** `rawInput`: the arguments exactly as the model wrote them, e.g. broken JSON (a small local model's slip). */
  | { toolCalls: ({ name: string; args: Record<string, unknown> } | { name: string; rawInput: string })[] }
  /** A slow model: answers after `delayMs`, or fails as a real call does if the caller cancels first. */
  | { delayMs: number; reply: ScriptedReply };

type PromptPart = { type: string; text?: string; toolName?: string; output?: unknown };
type PromptMessage = { role: string; content: string | PromptPart[] };

function textOf(content: string | PromptPart[]): string {
  return typeof content === "string" ? content : content.map((p) => p.text ?? "").join("");
}

export function scriptedAgent(reply: (call: ScriptedCall, n: number) => ScriptedReply) {
  const calls: ScriptedCall[] = [];
  const model = new MockLanguageModelV3({
    doGenerate: async (opts) => {
      const prompt = opts.prompt as unknown as PromptMessage[];
      const choice = opts.toolChoice as { type: string; toolName?: string } | undefined;
      const call: ScriptedCall = {
        system: prompt.filter((m) => m.role === "system").map((m) => textOf(m.content)),
        user: prompt.filter((m) => m.role === "user").map((m) => textOf(m.content)),
        tools: ((opts.tools ?? []) as { name: string }[]).map((t) => t.name),
        toolChoice: choice ? (choice.type === "tool" ? choice.toolName! : choice.type) : "auto",
        toolResults: prompt
          .filter((m) => m.role === "tool")
          .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
          .map((part) => ({ toolName: part.toolName ?? "", output: (part.output as { value?: unknown } | undefined)?.value ?? part.output })),
        ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
      };
      calls.push(call);
      let out = reply(call, calls.length);
      while (typeof out === "object" && "delayMs" in out) {
        const signal = opts.abortSignal;
        const wait = out.delayMs;
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, wait);
          signal?.addEventListener("abort", () => (clearTimeout(t), reject(signal.reason ?? new Error("aborted"))), { once: true });
        });
        out = out.reply;
      }
      if (typeof out === "object" && "toolCalls" in out) {
        return {
          content: out.toolCalls.map((c, i) => ({ type: "tool-call" as const, toolCallId: `call-${calls.length}-${i}`, toolName: c.name, input: "rawInput" in c ? c.rawInput : JSON.stringify(c.args) })),
          finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
          usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } },
          warnings: [],
        };
      }
      const { text, finishReason } = typeof out === "string" ? { text: out, finishReason: "stop" as const } : out;
      return {
        content: [{ type: "text", text }],
        finishReason: { unified: finishReason ?? "stop", raw: finishReason ?? "stop" },
        usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } },
        warnings: [],
      };
    },
  });
  // Like the engine's own agents (engine.ts): no default error processors, so a
  // thrown reply reaches the engine's retry policy exactly once per call.
  const agent = new Agent({ id: "scripted", name: "scripted", instructions: "Test model.", model, errorProcessorDefaults: false });
  // Typed as Mastra's own model config, not as the mock's class. The mock comes
  // from the host's `ai`, and a newer `ai` (7.1) types it against a newer
  // provider spec than the one Mastra pins, though it runs the same. Found by
  // scripts/check-consumer.sh installing the package next to the latest `ai`.
  return { agent, calls, model: model as unknown as MastraModelConfig };
}

export function hashEmbedder(dimensions: number) {
  return async (texts: string[]): Promise<number[][]> =>
    texts.map((t) => {
      const v = new Array<number>(dimensions).fill(0);
      for (const w of t.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
        let h = 2166136261;
        for (const ch of w) h = Math.imul(h ^ ch.codePointAt(0)!, 16777619);
        v[Math.abs(h) % dimensions]! += 1;
      }
      const norm = Math.hypot(...v) || 1;
      return v.map((x) => x / norm);
    });
}
