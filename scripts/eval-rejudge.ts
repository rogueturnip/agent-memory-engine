/**
 * Grade a finished LongMemEval run again with another judge, without answering anything again.
 *
 *   bun scripts/eval-rejudge.ts --judge ollama/qwen3:32b <run dir> [<run dir> ...]
 *
 * Each run dir is a `--out` of eval-longmemeval.ts (its results.jsonl holds every answer). The
 * verdicts go to `<run dir>/rejudge-<judge>.json`, beside the original summary, and a line per run
 * shows both scores. A judge from another model family than the answerer tells whether the run's
 * own judge graded its answers too kindly.
 *
 * Only `ollama/<model>` judges: a local model costs nothing. OLLAMA_URL overrides the address.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { loadQuestions } from "../evals/longmemeval/dataset";
import { judgeByVote, judgePrompt, JUDGE_SETTINGS, type JudgeCall } from "../evals/longmemeval/judge";

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  options: { judge: { type: "string" }, variant: { type: "string", default: "oracle" } },
  allowPositionals: true,
});
if (!values.judge?.startsWith("ollama/") || positionals.length === 0) {
  console.error("usage: bun scripts/eval-rejudge.ts --judge ollama/<model> <run dir> [...]");
  process.exit(2);
}
const model = values.judge.slice("ollama/".length);
const url = `${(process.env.OLLAMA_URL ?? "http://localhost:11434").replace(/\/$/, "")}/api/chat`;

const judge: JudgeCall = async (prompt) => {
  const res = await fetch(url, {
    method: "POST",
    body: JSON.stringify({
      model,
      stream: false,
      think: false,
      // LongMemEval's prompt alone, as the reference judge gets it. A "strict grader" system line
      // made Qwen3-32B answer "No" to right answers ("4" for 4 pieces of furniture).
      messages: [{ role: "user", content: prompt }],
      options: { temperature: JUDGE_SETTINGS.temperature, num_predict: JUDGE_SETTINGS.maxTokens },
    }),
    timeout: false,
  } as RequestInit);
  if (!res.ok) throw new Error(`ollama ${res.status}: ${await res.text()}`);
  const out = (await res.json()) as { message: { content: string }; prompt_eval_count?: number; eval_count?: number };
  return { text: out.message.content, usage: { inputTokens: out.prompt_eval_count ?? 0, outputTokens: out.eval_count ?? 0 } };
};

const file = values.variant === "s" ? "longmemeval_s_cleaned.json" : "longmemeval_oracle.json";
const questions = new Map(loadQuestions(join(homedir(), ".cache", "agent-memory-engine-evals", file)).map((q) => [q.question_id, q]));

type Result = { questionId: string; abstention: boolean; hypothesis: string; correct: boolean; error?: string };

for (const dir of positionals) {
  const path = join(dir, "results.jsonl");
  if (!existsSync(path)) {
    console.error(`${dir}: no results.jsonl`);
    continue;
  }
  const results = readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Result);
  const verdicts: { questionId: string; before: boolean; after: boolean; replies: string[] }[] = [];
  for (const r of results) {
    const q = questions.get(r.questionId);
    if (!q) throw new Error(`${r.questionId} is not in ${file}`);
    // An errored question has no answer to grade: wrong under every judge.
    const after = r.error ? { correct: false, replies: [] } : await judgeByVote(judge, judgePrompt(q.question_type, q.question, q.answer, r.hypothesis, r.abstention));
    verdicts.push({ questionId: r.questionId, before: r.correct, after: after.correct, replies: after.replies });
  }
  const pct = (n: number) => `${Math.round((100 * n) / verdicts.length)}%`;
  const before = verdicts.filter((v) => v.before).length;
  const after = verdicts.filter((v) => v.after).length;
  const flipped = verdicts.filter((v) => v.before !== v.after).map((v) => `${v.questionId} ${v.before ? "right→wrong" : "wrong→right"}`);
  writeFileSync(join(dir, `rejudge-${model.replace(/[^a-z0-9.]+/gi, "-")}.json`), JSON.stringify({ judge: values.judge, before, after, total: verdicts.length, verdicts }, null, 2));
  console.log(`${dir}: ${pct(before)} → ${pct(after)}${flipped.length ? ` (${flipped.join(", ")})` : ""}`);
}
