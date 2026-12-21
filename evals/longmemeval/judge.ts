/**
 * LongMemEval's own answer judge, so our score is comparable with published ones.
 *
 * The prompt templates below are COPIED VERBATIM from LongMemEval's
 * `src/evaluation/evaluate_qa.py` (https://github.com/xiaowu0162/LongMemEval),
 * Copyright (c) 2024 Di Wu, MIT License — see ./LICENSE-LongMemEval.txt.
 * They are deliberately not reworded: any change to the judge moves the score,
 * and then our number would not mean what a published number means.
 *
 * The reference settings: judge model gpt-4o-2024-08-06, temperature 0,
 * max_tokens 10, and a response counts as correct when it contains "yes".
 */

export type QuestionType =
  | "single-session-user"
  | "single-session-assistant"
  | "single-session-preference"
  | "multi-session"
  | "temporal-reasoning"
  | "knowledge-update";

/** The judge LongMemEval's paper used: named in reports, so a score's comparability is stated, never run. */
export const JUDGE_REFERENCE = { model: "gpt-4o-2024-08-06", temperature: 0, maxTokens: 10 } as const;

/**
 * The judge every eval runs (a gateway model id). GPT-4o is old and on its way
 * out, so a current model grades with LongMemEval's own prompts. Chosen on
 * 2026-12-21 against answers with known verdicts: gpt-6.2-sol was right 10/10
 * at about 1 s and $0.0004 a verdict; gpt-6-luna, cheaper, was right 9/10 and
 * slower, and a wrong verdict costs more than the difference.
 */
export const JUDGE_MODEL = "openai/gpt-6.2-sol";

/**
 * What we send. A reasoning model spends output tokens thinking before its
 * "yes"/"no", so the cap leaves room for that; the label only looks for "yes".
 */
export const JUDGE_SETTINGS = { temperature: 0, maxTokens: 1024 } as const;

export function judgePrompt(task: QuestionType, question: string, answer: string, response: string, abstention: boolean): string {
  if (abstention) {
    return `I will give you an unanswerable question, an explanation, and a response from a model. Please answer yes if the model correctly identifies the question as unanswerable. The model could say that the information is incomplete, or some other information is given but the asked information is not.\n\nQuestion: ${question}\n\nExplanation: ${answer}\n\nModel Response: ${response}\n\nDoes the model correctly identify the question as unanswerable? Answer yes or no only.`;
  }
  switch (task) {
    case "single-session-user":
    case "single-session-assistant":
    case "multi-session":
      return `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no. \n\nQuestion: ${question}\n\nCorrect Answer: ${answer}\n\nModel Response: ${response}\n\nIs the model response correct? Answer yes or no only.`;
    case "temporal-reasoning":
      return `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no. In addition, do not penalize off-by-one errors for the number of days. If the question asks for the number of days/weeks/months, etc., and the model makes off-by-one errors (e.g., predicting 19 days when the answer is 18), the model's response is still correct. \n\nQuestion: ${question}\n\nCorrect Answer: ${answer}\n\nModel Response: ${response}\n\nIs the model response correct? Answer yes or no only.`;
    case "knowledge-update":
      return `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response contains some previous information along with an updated answer, the response should be considered as correct as long as the updated answer is the required answer.\n\nQuestion: ${question}\n\nCorrect Answer: ${answer}\n\nModel Response: ${response}\n\nIs the model response correct? Answer yes or no only.`;
    case "single-session-preference":
      return `I will give you a question, a rubric for desired personalized response, and a response from a model. Please answer yes if the response satisfies the desired response. Otherwise, answer no. The model does not need to reflect all the points in the rubric. The response is correct as long as it recalls and utilizes the user's personal information correctly.\n\nQuestion: ${question}\n\nRubric: ${answer}\n\nModel Response: ${response}\n\nIs the model response correct? Answer yes or no only.`;
  }
}

/** The reference's rule, exactly: correct when the judge's reply contains "yes". */
export function judgeLabel(reply: string): boolean {
  return reply.trim().toLowerCase().includes("yes");
}

/** What the judge is called with: one LongMemEval prompt in, the model's raw reply out. */
export type JudgeCall = (prompt: string) => Promise<{ text: string; usage: { inputTokens: number; outputTokens: number } }>;

/** How many verdicts a vote takes. */
export const JUDGE_VOTES = 3;

/**
 * The majority of three verdicts on one answer. One call is not steady even at
 * temperature 0: gpt-6.2-sol split "no / no / yes" on the same answer to
 * gpt4_7fce9456, so a single verdict made run-to-run noise look like a
 * change. It stops once two agree, so an answer the judge is sure of costs two
 * calls, not three. Departs from the reference's single call, and reports say so.
 */
export async function judgeByVote(judge: JudgeCall, prompt: string): Promise<{ correct: boolean; replies: string[]; usage: { inputTokens: number; outputTokens: number } }> {
  const replies: string[] = [];
  const usage = { inputTokens: 0, outputTokens: 0 };
  const need = Math.floor(JUDGE_VOTES / 2) + 1;
  let yes = 0;
  while (yes < need && replies.length - yes < need) {
    const r = await judge(prompt);
    replies.push(r.text);
    usage.inputTokens += r.usage.inputTokens;
    usage.outputTokens += r.usage.outputTokens;
    if (judgeLabel(r.text)) yes++;
  }
  return { correct: yes >= need, replies, usage };
}
