import { createOpenRouterDecisionProvider, type DecisionProvider } from "../decisions.js";
import type { GhostByokConnection } from "./ghost.js";
import type { WordGuess } from "./ghost-words.js";

/** Leave room for names in the reply even with a long prompt history. */
function candidates({ pair, single, nearby, all }: WordGuess, writer: string) {
  const context = [...pair, ...single];
  const choices = new Map<string, string>();
  if (writer) choices.set(writer.toLowerCase(), writer);
  for (const { word } of [...context.slice(0, 8), ...nearby.slice(0, 6), ...context, ...all]) {
    const key = word.toLowerCase();
    if (!choices.has(key)) choices.set(key, word);
    if (choices.size === 16) break;
  }
  return [...choices.values()];
}

/** An empty suggestion means abstain. Undefined means use the ordinary suggestion. */
export async function judgeWord(
  judge: DecisionProvider | GhostByokConnection,
  guess: WordGuess,
  text: string,
  writer: { word: string; text: string; source: string },
  signal: AbortSignal,
  threshold = 0.5,
) {
  if (signal.aborted) return;
  const { prefix, reply } = guess;
  const options = candidates(guess, writer.word);
  // A choice needs two options. Keep a writer's uncontested suggestion as usual.
  if (options.length < 2) {
    if (writer.word || !guess.suffix) return;
    return { text: guess.share > threshold ? guess.suffix : "", source: "words" };
  }

  const criteria = Object.fromEntries(options.map((word) => [word, null]));
  const next = { type: "choice", instructions: "Which word does the user write in the gap?", criteria } as const;
  const state = {
    "the assistant's last message": reply.slice(-1200),
    "the user is typing": text.slice(0, -prefix.length) + "___",
  };
  const provider =
    "decide" in judge ? judge : createOpenRouterDecisionProvider({ ...judge, model: "google/gemini-decision-2" });
  const { answers } = await provider.decide({ state, questions: { next } }, { signal });
  const answer = answers.next;
  if (answer?.type !== "choice" || !options.includes(answer.choice)) return;
  const { choice } = answer;
  const probability = answer.probabilities?.[choice] ?? answer.confidence ?? 0;
  if (probability <= threshold) return { text: "", source: "words" };
  return choice === writer.word
    ? { text: writer.text, source: writer.source }
    : { text: choice.slice(prefix.length), source: "words", judged: true };
}
